// Runs on e-reader browsers as old as Kobo WebKit 538.1, so it must be plain ES5:
// `var` only, no `let` or `const`, no arrow functions.
(function () {
  var messages = {};
  var el = document.getElementById('i18n-data');
  if (el && el.textContent) {
    try {
      var parsed = JSON.parse(el.textContent);
      if (parsed && typeof parsed === 'object') {
        messages = parsed;
      }
    } catch (_) {}
  }

  function has(obj, key) {
    return Object.prototype.hasOwnProperty.call(obj, key);
  }

  function interpolate(template, params) {
    if (!params) {
      return template;
    }
    return template.replace(/\{(\w+)\}/g, function (match, name) {
      return has(params, name) ? String(params[name]) : match;
    });
  }

  window.t = function (key, params) {
    var template = has(messages, key) ? messages[key] : key;
    return interpolate(template, params);
  };

  // Plural message: `group.one` when count is 1, otherwise `group.other`, as in tc() in
  // src/i18n.ts. `{count}` is always available to the template.
  window.tc = function (group, count, params) {
    var merged = {};
    var k;
    if (params) {
      for (k in params) {
        if (has(params, k)) {
          merged[k] = params[k];
        }
      }
    }
    merged.count = count;
    return window.t(group + (count === 1 ? '.one' : '.other'), merged);
  };
})();
