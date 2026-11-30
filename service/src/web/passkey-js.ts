// The only script the account pages run: the two WebAuthn calls (a passkey cannot be made or used without one; architecture, stage 9 acceptance 6: pages work
// without JavaScript except the passkey and Turnstile steps). It is fixed text, put in the page with the CSP's nonce; the options arrive in a JSON data block
// beside it, and the answer is put in a hidden field of an ordinary form, so it travels with the CSRF value and no `connect-src` is needed.

const HELPERS = `
var dec = function (s) { s = s.replace(/-/g, '+').replace(/_/g, '/'); var bin = atob(s + '==='.slice(0, (4 - s.length % 4) % 4)); var out = new Uint8Array(bin.length); for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i); return out.buffer; };
var enc = function (buf) { var b = new Uint8Array(buf), s = ''; for (var i = 0; i < b.length; i++) s += String.fromCharCode(b[i]); return btoa(s).replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/, ''); };
var form = document.getElementById('passkey-form'), button = document.getElementById('passkey-go'), message = document.getElementById('passkey-message');
var options = function () { return JSON.parse(document.getElementById('passkey-options').textContent); };
var fail = function (text) { message.textContent = text; message.hidden = false; button.disabled = false; };
if (!window.PublicKeyCredential) { fail('This browser cannot use passkeys.'); button.disabled = true; }
`;

export const CREATE_SCRIPT = `(function () {${HELPERS}
button.addEventListener('click', function () {
  button.disabled = true; message.hidden = true;
  var o = options();
  o.challenge = dec(o.challenge); o.user.id = dec(o.user.id);
  o.excludeCredentials = o.excludeCredentials.map(function (c) { var d = { type: c.type, id: dec(c.id) }; if (c.transports.length) d.transports = c.transports; return d; });
  navigator.credentials.create({ publicKey: o }).then(function (c) {
    var r = c.response;
    form.elements.response.value = JSON.stringify({ id: c.id, rawId: enc(c.rawId), type: c.type, response: { clientDataJSON: enc(r.clientDataJSON), attestationObject: enc(r.attestationObject), transports: r.getTransports ? r.getTransports() : [] } });
    form.submit();
  }).catch(function () { fail('No passkey was made. You can try again.'); });
});
}());`;

export const GET_SCRIPT = `(function () {${HELPERS}
button.addEventListener('click', function () {
  button.disabled = true; message.hidden = true;
  var o = options();
  o.challenge = dec(o.challenge);
  navigator.credentials.get({ publicKey: o }).then(function (c) {
    var r = c.response;
    form.elements.response.value = JSON.stringify({ id: c.id, rawId: enc(c.rawId), type: c.type, response: { clientDataJSON: enc(r.clientDataJSON), authenticatorData: enc(r.authenticatorData), signature: enc(r.signature), userHandle: r.userHandle ? enc(r.userHandle) : null } });
    form.submit();
  }).catch(function () { fail('That did not work. You can try again, or sign in with an email link.'); });
});
}());`;

/** A JSON data block the browser never runs; `<` is escaped so no value can close the element. */
export function jsonBlock(id: string, value: unknown): string {
  return `<script type="application/json" id="${id}">${JSON.stringify(value).replace(/</g, '\\u003c')}</script>`;
}
