// Shared by the server-rendered account pages. Bundled with the Worker and rendered under the page's CSP nonce.
export const ACCOUNT_STYLES = `
:root {
  color-scheme: light dark;
  --space-1: .25rem;
  --space-2: .5rem;
  --space-3: .75rem;
  --space-4: 1rem;
  --space-5: 1.25rem;
  --space-6: 1.5rem;
  --space-8: 2rem;
  --space-12: 3rem;
  --radius-control: .65rem;
  --canvas: #fffaf7;
  --surface: #fff;
  --text: #2a1c19;
  --muted: #6b5650;
  --line: #ebddd7;
  --control: #a58e85;
  --wash: #f9eee9;
  --accent: #be2c1a;
  --accent-hover: #9e2417;
  --on-accent: #fff;
  --danger: #a82118;
  --focus: #00762e;
  --shadow: 0 18px 65px #6e362814, 0 2px 6px #6e362809;
}

@media (prefers-color-scheme: dark) {
  :root {
    --canvas: #1a1210;
    --surface: #241a17;
    --text: #f6ece8;
    --muted: #c4b0a8;
    --line: #483630;
    --control: #92756b;
    --wash: #32231e;
    --accent: #ff8a76;
    --accent-hover: #ffab9c;
    --on-accent: #2a120d;
    --danger: #ffab9c;
    --focus: #75e19a;
    --shadow: 0 18px 65px #09050445;
  }
}

* { box-sizing: border-box; }

body {
  background:
    radial-gradient(ellipse at 50% 0%, var(--wash) 0, transparent 34rem),
    var(--canvas);
  color: var(--text);
  font: 1rem / 1.55 system-ui, sans-serif;
  margin: 0;
  min-height: 100vh;
}

.shell {
  width: min(100% - 2rem, 33rem);
  margin-inline: auto;
  padding-block: clamp(var(--space-8), 7vh, 5rem) var(--space-12);
}

.masthead { margin: 0 0 var(--space-5); }

.brand {
  display: inline-flex;
  align-items: center;
  gap: .7rem;
  min-height: 2.75rem;
  color: var(--text);
  font-size: .95rem;
  font-weight: 750;
  text-decoration: none;
}

.brand:hover { text-decoration: underline; }

.brand-mark {
  position: relative;
  display: grid;
  place-items: center;
  width: 2.25rem;
  height: 2.25rem;
  border: 1px solid var(--line);
  border-radius: .7rem;
  background: var(--surface);
}

.brand-mark::before {
  content: "";
  width: 1.125rem;
  height: .9375rem;
  margin-top: var(--space-1);
  border-radius: 46% 46% 55% 55%;
  background: #eb3c27;
}

.brand-mark::after {
  content: "";
  position: absolute;
  width: .5rem;
  height: .25rem;
  top: .45rem;
  left: .91rem;
  border-radius: 0 70%;
  transform: rotate(-26deg);
  background: #009639;
}

main {
  background: var(--surface);
  border: 1px solid var(--line);
  border-top: 3px solid var(--accent);
  border-radius: 1.2rem;
  padding: clamp(var(--space-5), 5.4vw, 2.6rem);
  box-shadow: var(--shadow);
  overflow-wrap: anywhere;
}

h1, h2 { line-height: 1.17; text-wrap: balance; }

h1 {
  margin: 0 0 var(--space-6);
  font-size: clamp(2rem, 7vw, 2.7rem);
  letter-spacing: -.045em;
}

h2 {
  border-top: 1px solid var(--line);
  margin: 1.75rem 0 .85rem;
  padding-top: 1.3rem;
  font-size: 1.2rem;
  letter-spacing: -.02em;
}

p { margin: var(--space-3) 0; }
main > :last-child { margin-bottom: 0; }
a { color: var(--accent); text-underline-offset: .19em; }
a:hover { text-decoration-thickness: 2px; }

form { margin: 0; }
form + form { margin-top: .55rem; }

label {
  display: block;
  margin: 1rem 0 .375rem;
  font-size: .92rem;
  font-weight: 680;
}

input:not([type="hidden"]) {
  width: 100%;
  min-height: 2.85rem;
  border: 1px solid var(--control);
  border-radius: var(--radius-control);
  background: var(--surface);
  color: var(--text);
  padding: .65rem .8rem;
  font: inherit;
}

input::placeholder { color: var(--muted); }
input[name="code"] { font-family: ui-monospace, monospace; }

button, .provider-button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: 2.75rem;
  margin: .6rem .35rem 0 0;
  padding: .6rem var(--space-4);
  border: 1px solid transparent;
  border-radius: var(--radius-control);
  background: var(--accent);
  color: var(--on-accent);
  font: inherit;
  font-weight: 670;
  line-height: 1.3;
  text-align: center;
  text-decoration: none;
  cursor: pointer;
}

button:hover { background: var(--accent-hover); }
button:disabled { opacity: .65; cursor: wait; }

.secondary, .provider-button {
  border-color: var(--control);
  background: var(--surface);
  color: var(--text);
}

.secondary:hover, .provider-button:hover {
  background: var(--wash);
  text-decoration: none;
}

.danger {
  border-color: var(--control);
  background: var(--surface);
  color: var(--danger);
}

.danger:hover { background: var(--wash); }

:where(a, button, input):focus-visible {
  outline: 3px solid var(--focus);
  outline-offset: 3px;
}

.signin-form button, .provider-button {
  width: 100%;
  margin-right: 0;
}

.signin-form label:first-of-type { margin-top: 0; }

.divider {
  display: flex;
  align-items: center;
  gap: .8rem;
  margin: var(--space-5) 0;
  color: var(--muted);
  font-size: .8rem;
}

.divider::before, .divider::after {
  content: "";
  flex: 1;
  height: 1px;
  background: var(--line);
}

.signin-alternatives {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2) var(--space-4);
  justify-content: space-between;
  margin-top: 1.4rem;
  padding-top: 1.15rem;
  border-top: 1px solid var(--line);
  font-size: .9rem;
  font-weight: 670;
}

.signin-alternatives p { margin: 0; }
.providers { margin-top: .65rem; }
.cf-turnstile { margin-top: .7rem; }
.note { color: var(--muted); font-size: .91rem; }

.err, .status-panel {
  padding: .8rem .95rem;
  border: 1px solid var(--line);
  border-radius: var(--radius-control);
  background: var(--wash);
}

.err { color: var(--danger); }
.status-panel { margin-block: .9rem 1.1rem; }
.status-panel > :first-child { margin-top: 0; }
.status-panel h2 { border: 0; padding: 0; }
.status-panel button { margin-top: 0; }

.inline-form { display: inline-block; margin: 0; }
.action-row { display: flex; flex-wrap: wrap; gap: var(--space-2); }
.action-row form, .action-row button { margin: 0; }

.settings-list {
  list-style: none;
  margin: 0 0 .65rem;
  padding: 0;
}

.settings-list li {
  padding: .5rem 0;
  border-bottom: 1px solid var(--line);
}

.settings-list button { margin: .35rem 0 .1rem .35rem; min-height: 2.75rem; }

.codes {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 11rem), 1fr));
  gap: .45rem;
  padding: 0;
  list-style: none;
}

.codes li {
  background: var(--wash);
  border: 1px solid var(--line);
  border-radius: .45rem;
  padding: .55rem .7rem;
  text-align: center;
}

code {
  font: .875em ui-monospace, SFMono-Regular, Consolas, monospace;
  user-select: text;
}

pre {
  max-width: 100%;
  overflow-x: auto;
  padding: var(--space-3) var(--space-4);
  border: 1px solid var(--line);
  border-radius: var(--radius-control);
  background: var(--wash);
  overflow-wrap: normal;
}

.codes code { font-size: .855rem; }
`;
