// Explain page script. Talks only to this site's own api/explain. Everything shown from the
// server goes through esc(), and no inline script or style attribute is used, so the page can run
// under a strict Content-Security-Policy (vercel.json).
(function () {
  'use strict';
  var $ = function (id) { return document.getElementById(id); };
  var esc = function (s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); };
  var LV = { act: 'Action needed', look: "For teams' attention", low: 'Indirect', none: 'Not relevant' };
  var BANDS = ['act', 'look', 'low', 'none'];
  var TEAMS = ['Product', 'Collections', 'Compliance', 'Credit', 'IT', 'Ops'];
  var KEY = 'rbi-explain-passcode', mode = 'id', last = null, ticker = null;

  // Banknote-style line work, as on the tracker.
  (function () {
    var s = '';
    for (var k = 0; k < 22; k++) {
      var d = '';
      for (var x = -20; x <= 1220; x += 20) {
        var env = 70 + 60 * Math.sin(x / 260 + 1), y = 230 + env * Math.sin(x / 118 + k * .24) + 46 * Math.sin(x / 61 - k * .24) + k * 4;
        d += (d ? 'L' : 'M') + x + ' ' + y.toFixed(1);
      }
      s += '<path d="' + d + '" fill="none" stroke="#8d7bd0" stroke-width="1"/>';
    }
    $('lines').innerHTML = s;
  })();

  // Passcode: kept in this browser once it has worked.
  var saved = '';
  try { saved = localStorage.getItem(KEY) || ''; } catch (e) {}
  $('pass').value = saved;
  $('forget').hidden = !saved;
  $('forget').addEventListener('click', function () { try { localStorage.removeItem(KEY); } catch (e) {} $('pass').value = ''; $('forget').hidden = true; $('pass').focus(); });
  $('eye').addEventListener('click', function () {
    var show = $('pass').type === 'password';
    $('pass').type = show ? 'text' : 'password';
    $('eye').textContent = show ? 'Hide' : 'Show';
    $('eye').setAttribute('aria-pressed', String(show));
    $('eye').setAttribute('aria-label', show ? 'Hide passcode' : 'Show passcode');
  });

  function setMode(m) {
    mode = m;
    document.querySelectorAll('[data-mode]').forEach(function (b) { b.setAttribute('aria-pressed', String(b.dataset.mode === m)); });
    $('lText').hidden = m !== 'text'; $('lId').hidden = m !== 'id';
  }
  document.querySelectorAll('[data-mode]').forEach(function (b) { b.addEventListener('click', function () { setMode(b.dataset.mode); }); });
  document.querySelectorAll('[data-try]').forEach(function (b) {
    b.addEventListener('click', function () {
      $('rid').value = b.dataset.try;
      if (!$('pass').value) { $('pass').focus(); showErr('Type the passcode, then tap Explain.'); return; }
      $('f').requestSubmit();
    });
  });
  $('text').addEventListener('input', function () { $('count').textContent = $('text').value.length.toLocaleString('en-IN') + ' characters'; });

  var q = new URLSearchParams(location.search).get('id');
  if (q && /^\d{1,5}$/.test(q)) { setMode('id'); $('rid').value = q; }

  // Is the explainer switched on here? GitHub Pages has no function behind this page.
  function state(text, cls) { $('state').textContent = text; $('state').className = 'state ' + (cls || ''); }
  fetch('api/explain', { cache: 'no-store' }).then(function (r) { if (!r.ok) throw 0; return r.json(); }).then(function (s) {
    if (s.ready) state('Ready. ' + s.model + ', up to ' + s.cap + ' explanations a day.', 'ok');
    else state('Not switched on yet: the passcode or model key is missing on the server.', 'off');
  }).catch(function () {
    state('This copy of the page has no explainer behind it. It runs on the Vercel copy of the tracker.', 'off');
    $('go').disabled = true;
  });

  function showErr(m) { $('err').textContent = m; $('err').hidden = !m; }
  function plainList(a) { return a && a.length ? '<ul class="plain">' + a.map(function (x) { return '<li>' + esc(x) + '</li>'; }).join('') + '</ul>' : '<p class="quiet-note">None stated.</p>'; }
  function notStated(s) { return !s || /^not stated$/i.test(s); }

  // Older saved explainers have one effective_date; newer ones have a list.
  function effective(e) {
    if (Array.isArray(e.effective_dates)) return e.effective_dates.map(function (d) { return d.date + (d.covers ? ' (' + d.covers + ')' : ''); }).join('; ');
    return !e.effective_date || /^not stated$/i.test(e.effective_date) ? '' : e.effective_date;
  }

  function asText(r) {
    var e = r.explainer, t = [r.title, LV[r.band] + ' (score ' + r.final + ')'];
    if (r.llm && r.llm.why) t.push('Why: ' + r.llm.why);
    if (e) {
      t.push('', 'What changed: ' + e.what_changed, 'Applies to: ' + e.applies_to, 'Effective: ' + (effective(e) || 'not stated'));
      if (e.actions.length) { t.push('', 'Actions:'); e.actions.forEach(function (a) { t.push('- ' + a.team + ': ' + a.action + ' (para ' + a.para + (notStated(a.deadline) ? '' : ', deadline: ' + a.deadline) + ')' + (a.quote ? ' "' + a.quote + '"' : '')); }); }
      if (e.supersedes.length) t.push('', 'Replaces: ' + e.supersedes.join('; '));
      if (e.open_questions.length) t.push('', 'Open questions: ' + e.open_questions.join(' '));
    }
    if (r.link) t.push('', r.link);
    t.push('', 'Labels come from an AI model and fixed rules. Read the circular before acting.');
    return t.join('\n');
  }

  function render(r) {
    last = r;
    var band = BANDS.indexOf(r.band) >= 0 ? r.band : 'none';
    var e = r.explainer, L = r.llm || {};
    var src = r.source === 'tracker' ? 'From this morning\u2019s tracker run' : r.readFrom === 'pdf' ? 'Read from the PDF' : r.readFrom === 'pasted' ? 'From your pasted text' : 'Read from the RBI page';
    var h = '<div class="band ' + band + '"><b>' + Number(r.final) + '</b><strong>' + LV[band] + '</strong><span>Score out of 100. Rules alone gave ' + Number(r.rule) + (r.adjust && r.adjust.length ? '; raised by the hard rule' : '') + '.</span></div>' +
      '<div class="body"><div class="sect"><h2>' + esc(r.title) + '</h2>' + (L.why ? '<p class="why">' + esc(L.why) + '</p>' : '') +
      '<div class="meta"><span class="pill">' + src + '</span>' + (r.model ? '<span class="pill">' + esc(r.model) + '</span>' : '') + (L.confidence != null ? '<span class="pill">' + Math.round(L.confidence * 100) + '% confident</span>' : '') + '</div></div>' +
      '<div class="scale" aria-hidden="true"><div class="bar"><i class="none"></i><i class="low"></i><i class="look"></i><i class="act"></i></div><div class="pin" id="pin"></div><span class="s10">10</span><span class="s30">30</span><span class="s60">60</span></div>';
    if (r.pdfNote && r.readFrom !== 'pdf') h += '<p class="hint">' + esc(r.pdfNote) + '. Only the RBI page was read.</p>';
    if (e) {
      h += '<div class="facts"><div class="fact"><h3>What changed</h3><p>' + esc(e.what_changed) + '</p></div><div class="fact"><h3>Applies to</h3><p>' + esc(e.applies_to) + '</p></div><div class="fact"><h3>Effective</h3><p>' + esc(effective(e) || 'Not stated') + '</p></div></div>';
      var by = {};
      e.actions.forEach(function (a) { (by[a.team] = by[a.team] || []).push(a); });
      var teams = TEAMS.filter(function (t) { return by[t]; }).concat(Object.keys(by).filter(function (t) { return TEAMS.indexOf(t) < 0; }));
      h += '<div class="sect"><h3>Actions by team</h3>' + (teams.length ? '<div class="teams">' + teams.map(function (t) {
        return '<div class="team"><span>' + esc(t) + '</span><ul class="acts">' + by[t].map(function (a) {
          return '<li>' + esc(a.action) + (a.quote ? '<q>' + esc(a.quote) + '</q>' : '') + '<small><span class="pill">Para ' + esc(a.para) + '</span>' + (notStated(a.deadline) ? '' : '<span class="pill">Deadline: ' + esc(a.deadline) + '</span>') + '</small></li>';
        }).join('') + '</ul></div>';
      }).join('') + '</div>' : '<p class="quiet-note">No actions for NBFC teams.</p>') + '</div>';
      h += '<div class="sect"><h3>Replaces</h3>' + plainList(e.supersedes) + '</div><div class="sect"><h3>Open questions</h3>' + plainList(e.open_questions) + '</div>';
    } else if (r.dropped) {
      h += '<p class="quiet-note">' + esc(r.dropped) + '</p>';
    } else if (band !== 'act') {
      h += '<p class="quiet-note">The daily run writes a full explainer only for circulars that need action.</p>';
    }
    h += '<div class="foot">' + (r.link && /^https:\/\/www\.rbi\.org\.in\//.test(r.link) ? '<a class="btn quiet" href="' + esc(r.link) + '" target="_blank" rel="noopener noreferrer">Read on RBI site</a>' : '') +
      '<button class="btn quiet" type="button" id="cp">Copy as text</button><button class="btn quiet" type="button" id="dl">Download JSON</button></div></div>';
    $('out').innerHTML = h;
    $('out').hidden = false;
    // Positions set through the DOM, not style attributes, so the strict CSP holds.
    var sc = $('out').querySelector('.scale');
    sc.querySelector('.s10').style.left = '10%'; sc.querySelector('.s30').style.left = '30%'; sc.querySelector('.s60').style.left = '60%';
    requestAnimationFrame(function () { $('pin').style.left = Math.max(0, Math.min(100, Number(r.final) || 0)) + '%'; });
    $('cp').addEventListener('click', function () { navigator.clipboard.writeText(asText(last)).then(function () { $('cp').textContent = 'Copied'; }); });
    $('dl').addEventListener('click', function () {
      var a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([JSON.stringify(last, null, 2)], { type: 'application/json' }));
      a.download = 'rbi-explainer' + (last.id ? '-' + last.id : '') + '.json'; a.click();
      setTimeout(function () { URL.revokeObjectURL(a.href); }, 2000);
    });
    $('out').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  function loading(on) {
    var steps = mode === 'id' ? ['Fetching the circular from RBI\u2026', 'Reading its PDF\u2026', 'Scoring it for NBFC lenders\u2026', 'Writing actions by team\u2026'] : ['Scoring it for NBFC lenders\u2026', 'Writing actions by team\u2026'];
    clearInterval(ticker);
    $('go').disabled = on; $('go').classList.toggle('busy', on); $('goLbl').textContent = on ? 'Explaining' : 'Explain';
    if (!on) return;
    var i = 0;
    $('out').hidden = false;
    $('out').innerHTML = '<div class="skel"><i></i><i></i><i></i><p id="step">' + steps[0] + '</p></div>';
    ticker = setInterval(function () { i = Math.min(i + 1, steps.length - 1); var s = $('step'); if (s) s.textContent = steps[i]; }, 5000);
  }

  $('f').addEventListener('submit', function (ev) {
    ev.preventDefault();
    var body = { passcode: $('pass').value };
    if (!body.passcode) { showErr('Type the passcode first.'); $('pass').focus(); return; }
    if (mode === 'id') {
      body.id = $('rid').value.trim();
      if (!/^\d{1,5}$/.test(body.id)) { showErr('An RBI Id is a number, like 12848.'); $('rid').focus(); return; }
    } else body.text = $('text').value;
    showErr('');
    loading(true);
    fetch('api/explain', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), cache: 'no-store' })
      .then(function (r) { return r.json().catch(function () { return { error: 'The server sent back something unexpected (HTTP ' + r.status + ').' }; }).then(function (j) { return [r.ok, j]; }); })
      .then(function (x) {
        loading(false);
        if (!x[0]) { $('out').hidden = true; throw new Error(x[1].error || 'Something went wrong.'); }
        try { localStorage.setItem(KEY, body.passcode); $('forget').hidden = false; } catch (e) {}
        render(x[1]);
      })
      .catch(function (e) { loading(false); $('out').hidden = true; showErr(e.message); });
  });
})();
