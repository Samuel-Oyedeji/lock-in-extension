// Lock In — the lock overlay. Runs in every http(s) page; stays dormant until the background says the
// site is locked. Plain script (content scripts can't be ES modules).

(() => {
  const previous = window.__lockIn;
  if (previous) {
    if (previous.alive()) return;
    previous.destroy(); // left over from before the extension was reloaded
  }

  // Each step pushes harder, and its confirm button waits longer before it can be clicked.
  const STEPS = [
    {
      title: 'Bro, are you sure you actually want to remove this block?',
      lede: 'You set this limit for a reason.',
      yes: "Yes, I'm sure",
      wait: 3,
    },
    {
      title: 'You wanted to lock in. This is what you wanted.',
      lede: 'And now you want to remove it?',
      yes: 'Yes, remove it anyway',
      wait: 3,
    },
    {
      title: 'Bro, you have to lock in.',
      lede: 'Your future depends on how much you lock in. Not on one more scroll.',
      yes: 'I still want to remove it',
      wait: 4,
    },
    {
      title: 'Habits are formed by what you do repeatedly.',
      lede: 'Every time you remove a block, you get better at removing blocks. Is that the habit you want?',
      yes: "I know. I'm still removing it",
      wait: 5,
    },
    {
      title: 'The you that set this limit was right.',
      lede: "Close the tab and future you will thank you. Last chance. After this it's the password.",
      yes: 'Let me through',
      wait: 6,
    },
  ];

  // The cancel button hides: it shows up in a random corner for 2s, vanishes for 2.5s, then moves.
  const RUNAWAY_ON_MS = 2000;
  const RUNAWAY_OFF_MS = 2500;

  const CSS = `
    :host { all: initial; }
    * { box-sizing: border-box; }
    .scrim {
      --card: #e3ebe1; --ink: #1b2e4b; --muted: #55657a; --rule: rgba(27, 46, 75, .09); --red: #c8342b;
      --display: "DIN Condensed", "Barlow Condensed", "Roboto Condensed", "Arial Narrow", sans-serif;
      --body: -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif;
      position: fixed; inset: 0; display: grid; place-items: center; padding: 16px;
      background: rgba(9, 17, 31, .78);
      -webkit-backdrop-filter: blur(18px) saturate(.5); backdrop-filter: blur(18px) saturate(.5);
      font-family: var(--body); color: var(--ink);
      animation: fade .25s ease-out;
    }
    .card {
      position: relative; width: min(560px, 100%); max-height: calc(100vh - 32px); overflow: auto;
      padding: 40px 40px 28px; border-radius: 6px;
      background:
        repeating-linear-gradient(to bottom, transparent 0 31px, var(--rule) 31px 32px),
        var(--card);
      box-shadow: 0 30px 80px rgba(0, 0, 0, .45), 0 0 0 1px rgba(255, 255, 255, .25) inset;
    }
    .stamp {
      position: absolute; top: 26px; right: 26px; padding: 8px 12px 2px;
      border: 4px solid var(--red); border-radius: 6px; outline: 2px solid var(--red); outline-offset: 3px;
      color: var(--red); font: 700 34px/1 var(--display); letter-spacing: .1em;
      transform: rotate(-9deg); opacity: .88; mix-blend-mode: multiply;
      animation: stamp .42s cubic-bezier(.2, 1.6, .4, 1) .1s both;
    }
    .eyebrow {
      margin: 0 0 18px; font: 600 12px/1.3 ui-monospace, "SF Mono", Menlo, monospace;
      letter-spacing: .08em; text-transform: uppercase; color: var(--muted);
    }
    h1 {
      margin: 0 0 16px; padding-right: 120px; font: 700 clamp(40px, 7vw, 64px)/.9 var(--display);
      text-transform: uppercase; letter-spacing: .01em; color: var(--ink); text-wrap: balance;
    }
    .step h1 { padding-right: 0; font-size: clamp(34px, 6vw, 50px); }
    .lede { margin: 0 0 10px; font-size: 18px; line-height: 1.45; }
    .lede b { font-weight: 700; font-variant-numeric: tabular-nums; }
    .note { margin: 0; font-size: 14px; color: var(--muted); }
    .actions { display: grid; gap: 10px; margin-top: 28px; }
    button {
      appearance: none; cursor: pointer; min-height: 52px; padding: 14px 18px 10px; border-radius: 4px;
      font: 700 21px/1 var(--display); letter-spacing: .06em; text-transform: uppercase;
      transition: transform .08s ease, background-color .15s ease, opacity .15s ease;
    }
    button:active:not(:disabled) { transform: translateY(1px); }
    button:focus-visible, input:focus-visible { outline: 3px solid var(--red); outline-offset: 2px; }
    .primary { background: var(--ink); color: var(--card); border: 2px solid var(--ink); }
    .primary:hover { background: #24406a; }
    .secondary { background: transparent; color: var(--ink); border: 2px solid var(--ink); }
    .secondary:hover:not(:disabled) { background: rgba(27, 46, 75, .07); }
    button:disabled { opacity: .4; cursor: not-allowed; }
    .forgot { margin-top: 16px; text-align: center; }
    button.inline {
      min-height: 0; padding: 0; border: 0; background: none; color: var(--ink);
      font: inherit; letter-spacing: 0; text-transform: none; text-decoration: underline; text-underline-offset: 3px;
    }
    .hunt { margin: 20px 0 0; text-align: center; font-size: 14px; font-style: italic; color: var(--muted); }
    .runaway {
      position: fixed; z-index: 2; min-height: 44px; padding: 12px 16px 8px; font-size: 18px;
      background: var(--red); color: #fff; border: 2px solid var(--red);
      box-shadow: 0 12px 30px rgba(0, 0, 0, .45);
      transition: opacity .18s ease, transform .18s ease, visibility 0s;
    }
    .runaway:hover { background: #a92a22; }
    .runaway[data-state="off"] {
      opacity: 0; visibility: hidden; transform: scale(.8); pointer-events: none;
      transition: opacity .18s ease, transform .18s ease, visibility 0s .18s;
    }
    .dots { display: flex; gap: 6px; margin: 0 0 20px; }
    .dots i { width: 28px; height: 6px; border-radius: 3px; background: rgba(27, 46, 75, .18); }
    .dots i.on { background: var(--red); }
    input {
      width: 100%; height: 52px; padding: 0 14px; border: 2px solid var(--ink); border-radius: 4px;
      background: #f3f7f1; color: var(--ink); font: 500 18px var(--body);
    }
    .error { min-height: 20px; margin: 8px 0 0; font-size: 14px; color: var(--red); }
    .shake { animation: shake .35s; }
    @keyframes fade { from { opacity: 0; } }
    @keyframes stamp { from { opacity: 0; transform: rotate(-9deg) scale(1.9); } }
    @keyframes shake { 25% { transform: translateX(-8px); } 50% { transform: translateX(8px); } 75% { transform: translateX(-4px); } }
    @media (max-width: 520px) {
      .card { padding: 28px 22px 20px; }
      .stamp { position: static; display: inline-block; margin: 0 0 18px; font-size: 28px; }
      h1 { padding-right: 0; }
    }
    @media (prefers-reduced-motion: reduce) { .scrim, .stamp, .shake { animation: none; } }
  `;

  let hostEl = null;
  let root = null;
  let card = null;
  let info = null;
  let view = null;
  let observer = null;
  let timer = null;
  let countdown = null;
  let savedOverflow = null;
  let runTimer = null;
  let lastCorner = -1;

  const api = {
    alive() {
      try {
        return !!chrome.runtime?.id;
      } catch {
        return false;
      }
    },
    destroy() {
      hide();
    },
  };
  window.__lockIn = api;

  function send(msg) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(msg, (r) => {
          void chrome.runtime.lastError;
          resolve(r || {});
        });
      } catch {
        resolve({});
      }
    });
  }

  function fmt(sec) {
    sec = Math.max(0, Math.round(sec));
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    if (h) return m ? `${h}h ${m}m` : `${h}h`;
    if (m) return `${m}m`;
    return `${sec}s`;
  }

  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

  async function check() {
    if (!api.alive()) return hide();
    const s = await send({ type: 'status' });
    if (s.locked) show(s);
    else hide();
  }

  // ---------- page lock ----------

  // No page listener ever sees a key while locked. Keys aimed at the overlay keep their default action
  // (typing, Enter to submit); everything else is cancelled.
  function blockKeys(e) {
    if (!hostEl) return;
    e.stopImmediatePropagation();
    if (!e.composedPath().includes(hostEl)) e.preventDefault();
  }

  // Everything except the overlay becomes inert: unclickable, unfocusable, so pages like YouTube
  // can't pull focus out of the password field.
  const inerted = new Set();
  function inertPage() {
    for (const el of document.documentElement.children) {
      if (el === hostEl || el.tagName === 'HEAD' || el.inert) continue;
      el.inert = true;
      inerted.add(el);
    }
  }

  function pauseMedia() {
    if (hostEl && !hostEl.isConnected) (document.documentElement || document).appendChild(hostEl);
    for (const m of document.querySelectorAll('video, audio')) if (!m.paused) m.pause();
  }

  function lockPage() {
    const de = document.documentElement;
    savedOverflow = de.style.getPropertyValue('overflow');
    de.style.setProperty('overflow', 'hidden', 'important');
    for (const type of ['keydown', 'keypress', 'keyup']) window.addEventListener(type, blockKeys, true);
    pauseMedia();
    inertPage();
    timer = setInterval(pauseMedia, 500);
    observer = new MutationObserver(() => {
      if (hostEl && !hostEl.isConnected) document.documentElement.appendChild(hostEl);
      inertPage();
    });
    observer.observe(de, { childList: true });
  }

  function unlockPage() {
    const de = document.documentElement;
    if (savedOverflow) de.style.setProperty('overflow', savedOverflow);
    else de.style.removeProperty('overflow');
    for (const type of ['keydown', 'keypress', 'keyup']) window.removeEventListener(type, blockKeys, true);
    clearInterval(timer);
    observer?.disconnect();
    for (const el of inerted) el.inert = false;
    inerted.clear();
  }

  // ---------- overlay ----------

  function show(s) {
    info = s;
    if (hostEl) {
      if (view === 'main') render('main');
      return;
    }
    hostEl = document.createElement('lock-in-overlay');
    hostEl.style.cssText =
      'all:initial!important;position:fixed!important;inset:0!important;z-index:2147483647!important;display:block!important;';
    root = hostEl.attachShadow({ mode: 'open' });
    root.innerHTML = `<style>${CSS}</style><div class="scrim">
      <div class="card" role="dialog" aria-modal="true" aria-labelledby="li-title"></div>
      <button class="runaway" type="button" data-act="cancel" data-state="off">Cancel the lock</button></div>`;
    card = root.querySelector('.card');
    const scrim = root.querySelector('.scrim');
    scrim.addEventListener('click', onClick);
    scrim.addEventListener('submit', onSubmit);
    (document.documentElement || document).appendChild(hostEl);
    lockPage();
    render('main');
  }

  function hide() {
    if (!hostEl) return;
    clearInterval(countdown);
    stopRunaway();
    unlockPage();
    hostEl.remove();
    hostEl = root = card = null;
    view = null;
  }

  function render(next) {
    view = next;
    clearInterval(countdown);
    const i = info;
    if (next === 'main') {
      card.className = 'card';
      card.innerHTML = `
        <div class="stamp" aria-hidden="true">LOCKED</div>
        <p class="eyebrow">${esc(i.domain)} · ${i.blocked ? 'blocked' : 'daily limit hit'}</p>
        <h1 id="li-title">Bro, you have to lock in.</h1>
        ${
          i.blocked
            ? `<p class="lede">You blocked this site completely. You don't get any time on it today.</p>`
            : `<p class="lede">You spent <b>${fmt(i.used)}</b> on this site today, and you only wanted to spend <b>${fmt(i.limit * 60)}</b>.</p>`
        }
        ${i.canExtend ? '' : `<p class="note">You already used your ${i.extendMinutes} extra minutes today. No more extensions.</p>`}
        <div class="actions">
          <button class="primary" data-act="close">I'll lock in. Close this tab</button>
          ${i.canExtend ? `<button class="secondary" data-act="extend">Give me ${i.extendMinutes} more minutes</button>` : ''}
        </div>
        <p class="hunt">Since you've decided not to lock in, you have to find the cancel button.</p>`;
      startRunaway();
    } else if (next.startsWith('step')) {
      const n = Number(next.slice(4));
      const step = STEPS[n];
      stopRunaway();
      card.className = 'card step';
      card.innerHTML = `
        <p class="eyebrow">Removing the block · step ${n + 1} of ${STEPS.length}</p>
        <div class="dots" aria-hidden="true">${STEPS.map((_, k) => `<i class="${k <= n ? 'on' : ''}"></i>`).join('')}</div>
        <h1 id="li-title">${esc(step.title)}</h1>
        <p class="lede">${esc(step.lede)}</p>
        <div class="actions">
          <button class="primary" data-act="close">You're right. I'll lock in</button>
          <button class="secondary" data-act="next" disabled></button>
        </div>`;
      const btn = card.querySelector('[data-act="next"]');
      let left = step.wait;
      const tick = () => {
        btn.textContent = left ? `${step.yes} (${left})` : step.yes;
        btn.disabled = left > 0;
        left--;
        if (left < 0) clearInterval(countdown);
      };
      tick();
      countdown = setInterval(tick, 1000);
    } else if (next === 'password') {
      stopRunaway();
      card.className = 'card step';
      card.innerHTML = `
        <p class="eyebrow">Removing the block · password</p>
        <h1 id="li-title">${i.hasPassword ? 'Enter your password.' : 'Remove the block?'}</h1>
        <form>
          ${
            i.hasPassword
              ? `<input type="password" name="pw" autocomplete="off" placeholder="Password" aria-label="Lock-in password" required>`
              : `<p class="lede">You never set a password, so nothing is stopping you. Set one on the dashboard.</p>`
          }
          <p class="error" role="alert"></p>
          <div class="actions">
            <button class="secondary" type="submit">Remove the block for today</button>
            <button class="primary" type="button" data-act="close">Never mind, I'll lock in</button>
          </div>
          ${i.hasPassword ? `<p class="note forgot">Forgot it? <button class="link inline" type="button" data-act="dashboard">Reset it from the dashboard</button>. It takes 24 hours.</p>` : ''}
        </form>`;
    }
    const target = card.querySelector('input') || card.querySelector('.primary');
    target?.focus({ preventScroll: true });
    requestAnimationFrame(() => target?.isConnected && target.focus({ preventScroll: true }));
  }

  // ---------- the runaway cancel button ----------

  function startRunaway() {
    stopRunaway();
    const btn = root.querySelector('.runaway');
    const showIt = () => {
      let corner;
      do corner = Math.floor(Math.random() * 4);
      while (corner === lastCorner);
      lastCorner = corner;
      const edge = 16 + Math.random() * 32; // distance from the top/bottom edge
      const side = 16 + Math.random() * 120; // distance from the left/right edge, so it's never in the exact same spot
      btn.style.top = btn.style.bottom = btn.style.left = btn.style.right = 'auto';
      btn.style[corner < 2 ? 'top' : 'bottom'] = `${edge}px`;
      btn.style[corner % 2 ? 'right' : 'left'] = `${side}px`;
      btn.dataset.state = 'on';
      runTimer = setTimeout(hideIt, RUNAWAY_ON_MS);
    };
    const hideIt = () => {
      btn.dataset.state = 'off';
      runTimer = setTimeout(showIt, RUNAWAY_OFF_MS);
    };
    hideIt();
  }

  function stopRunaway() {
    clearTimeout(runTimer);
    const btn = root?.querySelector('.runaway');
    if (btn) btn.dataset.state = 'off';
  }

  async function onClick(e) {
    const el = e.target.closest('[data-act]');
    const act = el?.dataset.act;
    if (!act) return;
    if (act === 'cancel' && el.dataset.state !== 'on') return; // only catchable while it's showing
    if (act === 'close') send({ type: 'closeTab' });
    else if (act === 'dashboard') send({ type: 'openDashboard' });
    else if (act === 'extend') {
      e.target.disabled = true;
      await send({ type: 'extend' });
      check();
    } else if (act === 'cancel') render('step0');
    else if (act === 'next') {
      const n = Number(view.slice(4));
      render(n + 1 < STEPS.length ? 'step' + (n + 1) : 'password');
    }
  }

  async function onSubmit(e) {
    e.preventDefault();
    const form = e.target;
    const btn = form.querySelector('[type="submit"]');
    const input = form.querySelector('input');
    btn.disabled = true;
    const r = await send({ type: 'override', password: input ? input.value : '' });
    if (r.ok) return check();
    btn.disabled = false;
    form.querySelector('.error').textContent = 'Wrong password. The block stays.';
    if (input) {
      input.value = '';
      input.focus();
    }
    card.classList.remove('shake');
    void card.offsetWidth;
    card.classList.add('shake');
  }

  chrome.runtime.onMessage.addListener((msg, _sender, respond) => {
    if (msg?.type !== 'refresh') return;
    respond({ ok: true });
    check();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') check();
  });
  check();
})();
