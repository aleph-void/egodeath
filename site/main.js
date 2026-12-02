(function () {
  // Mobile menu
  var menuBtn = document.getElementById('mobile-menu-btn');
  var menu = document.getElementById('mobile-menu');
  if (menuBtn && menu) {
    menuBtn.addEventListener('click', function () {
      var open = menu.classList.toggle('open');
      menuBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
    });
    menu.querySelectorAll('a').forEach(function (a) {
      a.addEventListener('click', function () {
        menu.classList.remove('open');
        menuBtn.setAttribute('aria-expanded', 'false');
      });
    });
  }

  // Nav shadow on scroll
  var nav = document.getElementById('nav');
  if (nav) {
    window.addEventListener('scroll', function () {
      nav.style.boxShadow = window.scrollY > 10 ? 'var(--shadow-sm)' : 'none';
    }, { passive: true });
  }

  // Copy buttons
  document.querySelectorAll('[data-copy]').forEach(function (btn) {
    btn.addEventListener('click', function () {
      var src = document.getElementById(btn.getAttribute('data-copy'));
      if (!src || !navigator.clipboard) return;
      navigator.clipboard.writeText(src.textContent.trim()).then(function () {
        var label = btn.querySelector('span');
        btn.classList.add('copied');
        if (label) label.textContent = 'Copied';
        setTimeout(function () {
          btn.classList.remove('copied');
          if (label) label.textContent = 'Copy';
        }, 1600);
      }).catch(function () {});
    });
  });

  // Before / after tabs
  var tabs = document.querySelectorAll('.editor-tab');
  function selectTab(tab) {
    tabs.forEach(function (t) {
      var selected = t === tab;
      t.setAttribute('aria-selected', selected ? 'true' : 'false');
      document.getElementById(t.getAttribute('aria-controls')).hidden = !selected;
    });
  }
  tabs.forEach(function (tab) {
    tab.addEventListener('click', function () { selectTab(tab); });
  });

  var out = document.getElementById('sample-out');
  var meta = document.getElementById('editor-meta');
  // Set once the visitor runs the playground, so a late sample fetch can't
  // replace their result.
  var userRan = false;

  // Swap the static excerpt for the full sample output, which the deploy
  // workflow regenerates with the current egodeath build. The excerpt stays
  // if the fetch fails (or the page is opened from disk).
  if (out && window.fetch) {
    fetch('assets/sample/output.js')
      .then(function (r) { return r.ok ? r.text() : Promise.reject(r.status); })
      .then(function (text) {
        if (userRan) return;
        // Open on the first flattened function rather than the console stubs
        // at the top of the file; "Full output" links to the whole thing.
        var start = text.indexOf('while(true){switch(');
        out.textContent = start > 0 ? '…' + text.slice(start) : text;
        if (meta) {
          var kb = Math.round(new Blob([text]).size / 1024);
          meta.textContent = '8 lines → ' + kb + ' KB';
        }
      })
      .catch(function () { /* keep the excerpt */ });
  }

  // Playground: obfuscate the input pane in a Web Worker running the same
  // build as the CLI (bundled by the deploy workflow, see tools/browser/).
  var input = document.getElementById('play-in');
  var runBtn = document.getElementById('play-run');
  var budget = document.getElementById('play-budget');
  var cmd = document.getElementById('play-cmd');
  var full = document.getElementById('play-full');
  var tabOut = document.getElementById('tab-out');
  if (!input || !runBtn || !out || !window.Worker) {
    if (runBtn) runBtn.hidden = true;
    if (budget) budget.hidden = true;
    return;
  }

  var worker = null;
  var running = null; // { id, started }
  var nextId = 1;
  var blobUrl = null;

  function updateCmd() {
    if (cmd) cmd.textContent = 'npx egodeath --target-tokens ' + budget.value + ' ' + (userRan ? 'input.js' : 'license.js');
  }
  budget.addEventListener('change', updateCmd);

  function setRunning(on) {
    runBtn.textContent = on ? 'Cancel' : 'Obfuscate';
    runBtn.setAttribute('aria-pressed', on ? 'true' : 'false');
    budget.disabled = on;
  }

  function showError(message) {
    out.classList.add('play-error');
    out.textContent = message;
    if (meta) meta.textContent = 'failed';
  }

  function finish() {
    running = null;
    setRunning(false);
  }

  function getWorker() {
    if (worker) return worker;
    worker = new Worker('assets/playground/egodeath.worker.js');
    worker.onmessage = function (e) {
      var msg = e.data || {};
      if (!running || msg.id !== running.id) return;
      finish();
      if (!msg.ok) {
        showError('// egodeath could not obfuscate this input:\n// ' + String(msg.error).split('\n').join('\n// '));
        return;
      }
      out.classList.remove('play-error');
      out.textContent = msg.output;
      out.parentNode.scrollTop = 0;
      var bytes = new Blob([msg.output]).size;
      var lines = input.value.split('\n').length;
      if (meta) {
        meta.textContent = lines + (lines === 1 ? ' line' : ' lines') + ' → ' +
          (bytes < 1024 ? bytes + ' B' : Math.round(bytes / 1024) + ' KB') +
          ' · ' + (msg.ms / 1000).toFixed(1) + ' s';
      }
      if (full) {
        if (blobUrl) URL.revokeObjectURL(blobUrl);
        blobUrl = URL.createObjectURL(new Blob([msg.output], { type: 'text/plain;charset=utf-8' }));
        full.href = blobUrl;
      }
    };
    worker.onerror = function (e) {
      if (e && e.preventDefault) e.preventDefault();
      worker.terminate();
      worker = null;
      if (!running) return;
      finish();
      showError('// The obfuscator failed to load or crashed' + (e && e.message ? ':\n// ' + e.message : '.') +
        '\n// Run it locally instead: npx egodeath input.js');
    };
    return worker;
  }

  function cancel() {
    if (worker) worker.terminate();
    worker = null;
    finish();
    out.classList.remove('play-error');
    out.textContent = '// Cancelled.';
    if (meta) meta.textContent = 'cancelled';
  }

  function run() {
    if (running) { cancel(); return; }
    var code = input.value;
    if (!code.trim()) { input.focus(); return; }
    userRan = true;
    updateCmd();
    selectTab(tabOut);
    out.classList.remove('play-error');
    out.textContent = '// Obfuscating…';
    if (meta) meta.textContent = 'obfuscating…';
    running = { id: nextId++ };
    setRunning(true);
    getWorker().postMessage({ id: running.id, code: code, targetTokens: Number(budget.value) });
  }

  runBtn.addEventListener('click', run);
  input.addEventListener('keydown', function (e) {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      run();
    }
  });
})();
