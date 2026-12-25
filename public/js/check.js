/*
 * Runs before anything else, and is written for very old browsers. It says so when the browser
 * can't run the portal, or when part of the page didn't download, instead of leaving it blank.
 */
(function () {
  var shown = false;

  function say(title, text, code) {
    if (shown) return;
    shown = true;
    function draw() {
      var app = document.getElementById('app');
      app.innerHTML = '<main class="screen"><h1></h1><p></p><button class="button primary" type="button">Try again</button><p class="screen-code"></p></main>';
      app.querySelector('h1').textContent = title;
      app.querySelector('p').textContent = text;
      app.querySelector('.screen-code').textContent = code;
      app.querySelector('button').onclick = function () { location.reload(); };
    }
    if (document.getElementById('app')) draw(); else document.addEventListener('DOMContentLoaded', draw);
  }
  function tooOld() {
    say('This browser is too old', 'Update it, or open the portal in a newer Chrome, Edge, Firefox or Safari.', 'APP-02');
  }

  var script = document.createElement('script');
  if (!('noModule' in script) || !Element.prototype.replaceChildren || !Array.prototype.at || !window.HTMLDialogElement || !window.AbortController) {
    tooOld();
    return;
  }
  window.addEventListener('error', function (event) {
    if (event.target && event.target.tagName === 'SCRIPT') {
      say('The page didn’t load fully', 'Check your internet connection and try again.', 'APP-03');
    } else if (event.error instanceof SyntaxError && String(event.filename).indexOf(location.origin + '/js/') === 0) {
      // A file from an older version of the portal doesn't fit the others. Anything else is the browser's age.
      if (/import|export/i.test(event.message)) say('The page didn’t load fully', 'Try again to get the newest version.', 'APP-03'); else tooOld();
    }
  }, true);
})();
