import { bridge } from '../public/js/bridge.js';

const escapeHtml = (value) =>
  String(value).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

/** A whole page for an error, for when someone opened an address directly rather than from the portal. */
export const errorPage = ({ title, text, code, ref, businessName }) => `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(title)}</title>
  <meta name="robots" content="noindex">
  <link rel="icon" href="/brand/favicon.ico" sizes="48x48">
  <link rel="stylesheet" href="/css/brandbridge-kit.css">
  <link rel="stylesheet" href="/css/styles.css">
</head>
<body data-bb-surface="field">
  <main class="screen">
    <img class="screen-logo" src="/brand/logo.png" alt="${escapeHtml(businessName)}" width="345" height="280">
    ${bridge('gap')}
    <h1>${escapeHtml(title)}</h1>
    <p>${escapeHtml(text)}</p>
    <a class="button primary" href="/">Go to the order page</a>
    <p class="screen-code">${escapeHtml(ref ? `${code}, reference ${ref}` : code)}</p>
  </main>
</body>
</html>`;
