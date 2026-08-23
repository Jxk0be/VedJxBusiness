/**
 * LeadLine form capture.
 *
 *   <script src="https://api.frontedesk.com/f.js" data-site-key="..."></script>
 *
 * Enhances any <form data-leadline> already on the page. Deliberately does not
 * style anything: the form keeps whatever the site already gave it, so this
 * looks native on every client site without a single per-client tweak.
 *
 * If this file fails to load or throws, the form still submits normally. A
 * broken script must never be the reason a homeowner cannot reach a plumber.
 */
(function () {
  'use strict';

  var script = document.currentScript;
  if (!script) return;

  var SITE_KEY = script.getAttribute('data-site-key');
  if (!SITE_KEY) return;

  var API = (script.getAttribute('data-api') || script.src.replace(/\/f\.js.*$/, '')).replace(/\/$/, '');
  var CONSENT =
    script.getAttribute('data-consent') ||
    'By submitting this form you agree to be contacted about your request.';
  var SUCCESS =
    script.getAttribute('data-success') ||
    'Thanks — we have your message and will get back to you shortly.';
  var HONEYPOT = 'website';

  function ready(fn) {
    if (document.readyState !== 'loading') fn();
    else document.addEventListener('DOMContentLoaded', fn);
  }

  function field(form, names) {
    for (var i = 0; i < names.length; i++) {
      var el = form.querySelector('[name="' + names[i] + '"]');
      if (el && el.value != null && String(el.value).trim() !== '') return String(el.value).trim();
    }
    return undefined;
  }

  function addHoneypot(form) {
    if (form.querySelector('[name="' + HONEYPOT + '"]')) return;
    var wrap = document.createElement('div');
    // Off-screen rather than display:none — some bots skip hidden fields.
    wrap.setAttribute('aria-hidden', 'true');
    wrap.style.cssText =
      'position:absolute!important;left:-9999px!important;top:auto;width:1px;height:1px;overflow:hidden';
    var input = document.createElement('input');
    input.type = 'text';
    input.name = HONEYPOT;
    input.tabIndex = -1;
    input.autocomplete = 'off';
    wrap.appendChild(input);
    form.appendChild(wrap);
  }

  function addConsent(form) {
    if (form.querySelector('[data-leadline-consent]')) return;
    var note = document.createElement('p');
    note.setAttribute('data-leadline-consent', '');
    note.style.cssText = 'font-size:0.85em;opacity:0.75;margin:0.75em 0';
    note.textContent = CONSENT;
    var button = form.querySelector('[type="submit"], button:not([type="button"])');
    if (button && button.parentNode) button.parentNode.insertBefore(note, button);
    else form.appendChild(note);
  }

  function say(form, text, isError) {
    var box = form.querySelector('[data-leadline-status]');
    if (!box) {
      box = document.createElement('p');
      box.setAttribute('data-leadline-status', '');
      box.setAttribute('role', 'status');
      box.setAttribute('aria-live', 'polite');
      box.style.cssText = 'margin:0.75em 0';
      form.appendChild(box);
    }
    box.style.opacity = isError ? '1' : '';
    box.textContent = text;
    return box;
  }

  function succeed(form) {
    var note = form.querySelector('[data-leadline-consent]');
    if (note) note.remove();
    Array.prototype.forEach.call(
      form.querySelectorAll('input, textarea, select, button'),
      function (el) {
        el.disabled = true;
      },
    );
    say(form, SUCCESS, false).style.fontWeight = '600';
  }

  function enhance(form) {
    addHoneypot(form);
    addConsent(form);

    form.addEventListener('submit', function (event) {
      // A second submit while the first is in flight would create two leads.
      if (form.getAttribute('data-leadline-busy') === '1') {
        event.preventDefault();
        return;
      }

      var trap = field(form, [HONEYPOT]);
      var payload = {
        siteKey: SITE_KEY,
        name: field(form, ['name', 'fullname', 'full_name', 'your-name']),
        email: field(form, ['email', 'your-email']),
        phone: field(form, ['phone', 'tel', 'telephone', 'your-phone']),
        message: field(form, ['message', 'comments', 'details', 'your-message']),
        pageUrl: location.href,
        consentText: CONSENT,
        website: trap,
      };

      var token = form.querySelector('[name="cf-turnstile-response"]');
      if (token && token.value) payload.turnstileToken = token.value;

      if (!payload.email && !payload.phone) return; // let the browser's own validation speak

      event.preventDefault();
      form.setAttribute('data-leadline-busy', '1');

      var button = form.querySelector('[type="submit"], button:not([type="button"])');
      var buttonText = button ? button.textContent : null;
      if (button) {
        button.disabled = true;
        button.textContent = 'Sending...';
      }

      function restore() {
        form.removeAttribute('data-leadline-busy');
        if (button) {
          button.disabled = false;
          if (buttonText !== null) button.textContent = buttonText;
        }
      }

      fetch(API + '/v1/leads', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      })
        .then(function (res) {
          return res.json().then(function (body) {
            return { status: res.status, body: body };
          });
        })
        .then(function (result) {
          if (result.body && result.body.ok) {
            succeed(form);
            return;
          }
          restore();
          say(
            form,
            (result.body && result.body.message) ||
              'Something went wrong sending that. Please try again, or call us.',
            true,
          );
        })
        .catch(function () {
          // Network died. If the form can post on its own, let it — better a
          // plain page reload than a lead that silently evaporates.
          var action = form.getAttribute('action');
          if (action) {
            form.removeAttribute('data-leadline-busy');
            HTMLFormElement.prototype.submit.call(form);
            return;
          }
          restore();
          say(form, 'We could not send that just now. Please call us instead.', true);
        });
    });
  }

  ready(function () {
    Array.prototype.forEach.call(document.querySelectorAll('form[data-leadline]'), enhance);
  });
})();
